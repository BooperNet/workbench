import { useState } from "react";
import type { AgentRequest, Expiry } from "../../shared/types";
import { Segmented } from "./ui";
import { envValue, variableError } from "../credentials";
import { validHost, withinPattern } from "../format";
import { href } from "../router";
import { actions, EXPIRY_LABEL, useStore } from "../store";
import type { AccessRequest } from "./RequestCard";

function SecretEffect({ r }: { r: Extract<AgentRequest, { kind: "secret" }> }) {
  const cred = useStore((s) => s.credentials.find((c) => c.name === r.name));
  if (!cred) {
    return (
      <div className="field">
        <span>Not stored yet</span>
        <small className="warn-text">No credential named {r.name} exists. Store a narrowly scoped one in <a href={href({ name: "access", tab: "credentials" })}>Access → Credentials</a>, then approve.</small>
      </div>
    );
  }
  return (
    <div className="field">
      <span>Approving adds this to {r.workbench}</span>
      <div className="mono box small">{cred.envVar}={envValue(cred)}</div>
      <small className="muted">
        {cred.delivery === "injected"
          ? <>A placeholder. The gateway puts the real value in <span className="mono">{cred.header ?? "Authorization"}</span> on {cred.hosts.join(", ")} only.</>
          : <>The real value: readable by the agent and anything it runs.</>}
        {" "}Scope: {cred.scope}. Reaches the env on the next run; the gateway binding is live.
      </small>
    </div>
  );
}

export function DecideForm({ r, onDone }: { r: AccessRequest; onDone: () => void }) {
  const requested = r.kind === "egress" ? r.domain : r.kind === "repo" ? r.permission : r.kind === "variable" ? r.suggested ?? ""
    : r.kind === "preview" ? String(r.port) : r.scope;
  const url = useStore((s) => s.workbenches.find((w) => w.name === r.workbench)?.preview);
  const [value, setValue] = useState(requested);
  const [expiry, setExpiry] = useState<Expiry>(r.runId ? "run" : "1h");
  const missing = useStore((s) => r.kind === "secret" && !s.credentials.some((c) => c.name === r.name));
  const [note, setNote] = useState("");
  const egressError = r.kind === "egress" && (!validHost(value) || !withinPattern(value, r.domain))
    ? `Must be ${r.domain} or narrower` : undefined;
  const isVar = r.kind === "variable";
  const varError = isVar ? variableError({ name: r.name, value }, []) : undefined;
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); }}>
      {r.kind === "egress" && (
        <label className="field">
          <span>Host to allow</span>
          <input className="mono" value={value} onChange={(e) => setValue(e.target.value.trim().toLowerCase())}
            autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          <small className={egressError ? "error" : "muted"}>
            {egressError ?? "You can narrow a wildcard to one host, never widen it."}
          </small>
        </label>
      )}
      {r.kind === "repo" && (
        <label className="field">
          <span>Permission</span>
          <Segmented label="Permission" value={value} onChange={setValue}
            options={[{ value: "read", label: "Read" }, ...(r.permission === "write" ? [{ value: "write", label: "Write" }] : [])]} />
        </label>
      )}
      {isVar && (
        <label className="field">
          <span>Value for <span className="mono">{r.name}</span></span>
          <input className="mono" value={value} maxLength={500} onChange={(e) => setValue(e.target.value)}
            autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          <small className={varError ? "error" : "muted"}>{varError ?? (r.suggested
            ? "Filled in with the agent's suggestion. Check it before you approve." : "Not a secret: the agent can read it.")}</small>
        </label>
      )}
      {r.kind === "secret" && <SecretEffect r={r} />}
      {r.kind === "preview" && (
        <div className="field">
          <span>Approving shows port {r.port} of {r.workbench}</span>
          <small className="muted">
            At its preview address, only to you (Cloudflare Access), while the workbench runs.
            {url && <> It shows port {url.port} now{url.addedBy === "user" ? ", from its setting: change that instead" : "; this replaces it"}.</>}
          </small>
        </div>
      )}
      <div className="field">
        <span>Expires</span>
        <Segmented label="Expiry" value={expiry} onChange={setExpiry}
          options={(["run", "1h", "24h", "7d", "never"] as Expiry[]).filter((v) => v !== "run" || r.runId).map((v) => ({
            value: v, label: v === "run" ? "This run" : v === "never" ? "Never" : v,
          }))} />
        <small className="muted">Access lasts {EXPIRY_LABEL[expiry]}.</small>
      </div>
      <label className="field">
        <span>Note to the agent (optional)</span>
        <textarea rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <div className="actions">
        <button type="button" className="btn danger"
          onClick={() => { actions.decide(r.id, { approve: false, note: note || undefined }); onDone(); }}>Deny</button>
        <button type="button" className="btn primary" disabled={!!egressError || !!varError || missing}
          onClick={() => {
            actions.decide(r.id, { approve: true, expiry, note: note || undefined,
              ...(isVar ? { value: value.trim() } : { narrowed: value !== requested ? value : undefined }) });
            onDone();
          }}>
          Approve{!isVar && value !== requested ? " narrowed" : ""}
        </button>
      </div>
    </form>
  );
}

