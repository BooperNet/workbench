import { useState } from "react";
import type { AgentRequest } from "../../shared/types";
import { Card, Icon, Sheet, Untrusted } from "./ui";
import { relTime, runRef } from "../format";
import { href } from "../router";
import { actions, useStore } from "../store";
import { DecideForm } from "./DecideForm";

/** Requests that touch something the plan keeps out of scope get a warning. */
function warnings(r: AgentRequest): string[] {
  const w: string[] = [];
  if (r.kind === "repo" && r.repo === "BooperNet/infra") {
    w.push("infra's PR workflows get secrets. The plan keeps it out of workbenches until that's fixed.");
  }
  if (r.kind === "repo" && r.permission === "write") w.push("Write lets the agent push branches and open PRs there.");
  if (r.kind === "egress" && r.domain.startsWith("*.")) w.push("Wildcard: covers every subdomain. Narrow it if you can.");
  if (r.kind === "variable") w.push("Agents can read the value, and it can end up in logs. Never enter a secret.");
  if (r.kind === "secret") w.push("The agent can use everything the stored credential allows, whatever scope it asked for.");
  if (r.kind === "preview") w.push("You'll see a page the agent wrote, on a boopernet.dev address. Don't sign in or approve anything on it.");
  return w;
}

const KIND = {
  egress: { icon: "globe", title: "Network access" },
  secret: { icon: "key", title: "Credential" },
  repo: { icon: "repo", title: "Repository access" },
  variable: { icon: "terminal", title: "Variable" },
  preview: { icon: "eye", title: "Preview" },
} as const;

export type AccessRequest = Exclude<AgentRequest, { kind: "question" }>;

export function RequestCard({ r }: { r: AccessRequest }) {
  const [open, setOpen] = useState(false);
  const run = useStore((s) => s.runs.find((x) => x.id === r.runId));
  const k = KIND[r.kind];
  const warns = warnings(r);
  // No one-tap approval for wildcards, credentials or repo access, or when
  // there is no run for the access to end with.
  const risky = warns.length > 0 || r.kind !== "egress" || !r.runId;
  return (
    <Card className="request">
      <div className="row between">
        <div className="row gap-s muted small"><Icon name={k.icon} size={15} /> {k.title}</div>
        <span className="muted small">{relTime(r.created)}</span>
      </div>
      <div className="target mono">
        {r.kind === "egress" && r.domain}
        {r.kind === "secret" && <>{r.name}<span className="target-sub">{r.hosts.length ? `stored, for ${r.hosts.join(", ")}` : "not stored, or has no hosts"}</span></>}
        {r.kind === "variable" && r.name}
        {r.kind === "repo" && <>{r.repo}<span className="target-sub">{r.permission}</span></>}
        {r.kind === "preview" && <>port {r.port}<span className="target-sub">shown at its preview address, behind your sign-in</span></>}
      </div>
      <div className="row gap-s wrap small">
        <a className="chip" href={href({ name: "workbench", wb: r.workbench, tab: "overview" })}>
          <Icon name="bench" size={13} /> {r.workbench}
        </a>
        {run && <a className="chip" href={href({ name: "run", id: run.id })}>run {run.id} · {runRef(run)}</a>}
      </div>
      {r.kind === "secret" && <Untrusted label="Scope the agent asked for">{r.scope}</Untrusted>}
      {r.kind === "variable" && r.suggested && <Untrusted label="Suggested value">{r.suggested}</Untrusted>}
      <Untrusted>{r.reason}</Untrusted>
      {warns.map((w) => <p key={w} className="warn-line"><Icon name="alert" size={14} /> {w}</p>)}
      <div className="actions">
        <button className="btn" onClick={() => actions.decide(r.id, { approve: false })}>Deny</button>
        {risky ? (
          <button className="btn primary" onClick={() => setOpen(true)}>Review…</button>
        ) : (
          <>
            <button className="btn" onClick={() => setOpen(true)}>Change…</button>
            <button className="btn primary" onClick={() => actions.decide(r.id, { approve: true, expiry: "run" })}>
              Allow for this run
            </button>
          </>
        )}
      </div>
      <Sheet open={open} title={`${k.title} for ${r.workbench}`} onClose={() => setOpen(false)}>
        <DecideForm r={r} onDone={() => setOpen(false)} />
      </Sheet>
    </Card>
  );
}

